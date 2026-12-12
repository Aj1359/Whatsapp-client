import { Router, Request, Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { WhatsAppClient } from '../whatsapp/client.js';
import { decryptToken } from '../lib/crypto.js';
import { normalisePhoneNumber } from '../lib/phone.js';
import { env } from '../config/env.js';
import { requireAuth } from '../middleware/auth.js';
import { getOrgId } from './settings.js';

const router = Router();
router.use(requireAuth);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB limit for Video, PDF documents, and Images
});

const waClient = new WhatsAppClient();

/**
 * Helper: Resolve a threadKey (numeric contactId or phone E.164 / unreg:+91...)
 */
async function resolveThreadTarget(client: any, orgId: string, rawKey: string) {
  const decoded = decodeURIComponent(rawKey || '').trim();
  const stripped = decoded.startsWith('unreg:') ? decoded.slice(6) : decoded;

  if (/^\d+$/.test(stripped)) {
    const contactId = parseInt(stripped, 10);
    const { rows } = await client.query(
      `SELECT id, name, whatsapp_e164, email, status FROM contacts WHERE id = $1 AND org_id = $2`,
      [contactId, orgId]
    );
    if (rows.length > 0) {
      return { contact: rows[0], contactId: rows[0].id as number, phoneE164: rows[0].whatsapp_e164 as string };
    }

    // Fallback: if contactId was orphaned by an earlier delete, recover via inbound_messages.from_e164
    const { rows: orphanRows } = await client.query(
      `SELECT from_e164, from_name FROM inbound_messages WHERE org_id = $1 AND contact_id = $2 ORDER BY received_at DESC LIMIT 1`,
      [orgId, contactId]
    );
    if (orphanRows.length > 0) {
      const recoveredPhone = orphanRows[0].from_e164 as string;
      const { rows: liveContacts } = await client.query(
        `SELECT id, name, whatsapp_e164, email, status FROM contacts WHERE whatsapp_e164 = $1 AND org_id = $2`,
        [recoveredPhone, orgId]
      );
      if (liveContacts.length > 0) {
        return {
          contact: liveContacts[0],
          contactId: liveContacts[0].id as number,
          phoneE164: liveContacts[0].whatsapp_e164 as string,
        };
      }
      return {
        contact: null,
        contactId: null as number | null,
        phoneE164: recoveredPhone,
        profileName: (orphanRows[0].from_name as string | null) || null,
      };
    }
  }

  const norm = normalisePhoneNumber(stripped, 'IN');
  const phoneE164 = norm.e164 || stripped;
  const { rows } = await client.query(
    `SELECT id, name, whatsapp_e164, email, status FROM contacts WHERE whatsapp_e164 = $1 AND org_id = $2`,
    [phoneE164, orgId]
  );
  if (rows.length > 0) {
    return { contact: rows[0], contactId: rows[0].id as number, phoneE164: rows[0].whatsapp_e164 as string };
  }

  // Fallback to unsaved inquiry lookup by from_e164
  const { rows: inbRows } = await client.query(
    `SELECT from_e164, from_name FROM inbound_messages WHERE org_id = $1 AND from_e164 = $2 ORDER BY received_at DESC LIMIT 1`,
    [orgId, phoneE164]
  );
  if (inbRows.length === 0) {
    return null;
  }

  return {
    contact: null,
    contactId: null as number | null,
    phoneE164: inbRows[0].from_e164 as string,
    profileName: (inbRows[0].from_name as string | null) || null,
  };
}

/**
 * GET /api/replies
 * Returns all inbound customer messages newest-first (notifications count each inquiry individually;
 * RepliesChatPage groups them by contact_id || from_e164 into one thread per user).
 */
router.get('/', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  const { handled } = req.query as Record<string, string>;

  let client;
  try {
    client = await pool.connect();

    let whereClause = `WHERE im.org_id = $1`;
    const params: any[] = [orgId];

    if (handled !== undefined) {
      params.push(handled === 'true');
      whereClause += ` AND im.handled = $${params.length}`;
    }

    const { rows } = await client.query(
      `SELECT im.id, im.org_id, c.id as contact_id, im.from_e164, im.from_name, im.wa_message_id,
              im.body, im.media, im.is_stop, im.handled, im.received_at, im.forwarded_at,
              im.matched_message_id, im.matched_campaign_id,
              c.name as contact_name,
              COALESCE(c.name, im.from_name, im.from_e164) as display_name,
              (c.id IS NOT NULL) as is_saved_contact,
              camp.name as matched_campaign_name
       FROM inbound_messages im
       LEFT JOIN contacts c ON c.org_id = im.org_id AND c.whatsapp_e164 = im.from_e164
       LEFT JOIN campaigns camp ON im.matched_campaign_id = camp.id
       ${whereClause}
       ORDER BY im.received_at DESC
       LIMIT 300`,
      params
    );

    return res.json({
      data: rows,
      total: rows.length,
    });
  } catch (err: any) {
    return res.status(500).json({
      error: { code: 'DATABASE_ERROR', message: err.message },
    });
  } finally {
    if (client) client.release();
  }
});

/**
 * GET /api/replies/media/:mediaId
 * Authenticated proxy to stream Meta inbound images/videos/documents to the portal UI.
 */
router.get('/media/:mediaId', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  const { mediaId } = req.params;

  let client;
  try {
    client = await pool.connect();
    const { rows } = await client.query(
      `SELECT token_encrypted, graph_version FROM whatsapp_accounts WHERE org_id = $1`,
      [orgId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_CONFIGURED', message: 'WhatsApp account not configured' } });
    }

    const token = decryptToken(rows[0].token_encrypted, env.ENCRYPTION_KEY);
    const wa = new WhatsAppClient(rows[0].graph_version || 'v21.0');
    const info = await wa.getMediaUrl(mediaId, token);
    const file = await wa.downloadMedia(info.url, token);

    res.setHeader('Content-Type', info.mime_type || file.contentType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.send(file.buffer);
  } catch (err: any) {
    return res.status(502).json({ error: { code: 'MEDIA_PROXY_FAILED', message: err.message } });
  } finally {
    if (client) client.release();
  }
});

/**
 * POST /api/replies/save-contact
 * Saves an unsaved inbound inquiry sender into the permanent Contacts table and links past messages.
 */
const saveContactSchema = z.object({
  phone: z.string().min(1, 'Phone is required'),
  name: z.string().min(1, 'Name is required'),
  email: z.string().email().optional().or(z.literal('')),
});

router.post('/save-contact', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  const parsed = saveContactSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: { code: 'INVALID_INPUT', issues: parsed.error.issues } });
  }

  const norm = normalisePhoneNumber(parsed.data.phone, 'IN');
  if (!norm.isValid || !norm.e164) {
    return res.status(400).json({ error: { code: 'INVALID_PHONE', message: 'Invalid phone number' } });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const existing = await client.query(
      `SELECT id, status FROM contacts WHERE org_id = $1 AND whatsapp_e164 = $2`,
      [orgId, norm.e164]
    );

    if (existing.rows.length > 0 && existing.rows[0].status === 'opted_out') {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: { code: 'CONTACT_OPTED_OUT', message: 'This contact opted out (STOP) and cannot be reactivated.' },
      });
    }

    const { rows } = await client.query(
      `INSERT INTO contacts (
         org_id, name, whatsapp_e164, phone_raw, email, status, opt_in_confirmed_at, opt_in_source
       ) VALUES ($1, $2, $3, $4, $5, 'active', NOW(), 'inbound_inquiry')
       ON CONFLICT (org_id, whatsapp_e164) DO UPDATE SET
         name = EXCLUDED.name,
         email = COALESCE(EXCLUDED.email, contacts.email),
         updated_at = NOW()
       RETURNING *`,
      [orgId, parsed.data.name.trim(), norm.e164, parsed.data.phone, parsed.data.email || null]
    );

    const contact = rows[0];
    await client.query(
      `UPDATE inbound_messages SET contact_id = $1 WHERE org_id = $2 AND from_e164 = $3`,
      [contact.id, orgId, norm.e164]
    );
    await client.query(
      `UPDATE outbound_replies SET contact_id = $1 WHERE org_id = $2 AND to_e164 = $3`,
      [contact.id, orgId, norm.e164]
    );

    await client.query('COMMIT');
    return res.status(201).json({ data: contact });
  } catch (err: any) {
    if (client) await client.query('ROLLBACK');
    return res.status(500).json({ error: { code: 'DATABASE_ERROR', message: err.message } });
  } finally {
    if (client) client.release();
  }
});

/**
 * GET /api/replies/forwards/log
 * Returns the forwarding audit log for settings.
 */
router.get('/forwards/log', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  let client;
  try {
    client = await pool.connect();
    const { rows } = await client.query(
      `SELECT f.id, f.to_e164, f.mode, f.status, f.error, f.created_at,
              im.body as customer_message,
              COALESCE(c.name, im.from_name, im.from_e164) as customer_name,
              COALESCE(c.whatsapp_e164, im.from_e164) as customer_phone
       FROM forwards f
       LEFT JOIN inbound_messages im ON f.inbound_message_id = im.id
       LEFT JOIN contacts c ON im.contact_id = c.id
       WHERE f.org_id = $1
       ORDER BY f.created_at DESC
       LIMIT 100`,
      [orgId]
    );
    return res.json({ data: rows });
  } catch (err: any) {
    return res.status(500).json({ error: { code: 'DATABASE_ERROR', message: err.message } });
  } finally {
    if (client) client.release();
  }
});

/**
 * POST /api/replies/thread/:threadKey/handled
 * Marks all unread inbound inquiries from this user thread as handled.
 */
router.post('/thread/:threadKey/handled', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  let client;
  try {
    client = await pool.connect();
    const target = await resolveThreadTarget(client, orgId, req.params.threadKey);
    if (!target) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Thread not found' } });
    }

    const { rowCount } = await client.query(
      `UPDATE inbound_messages
       SET handled = true
       WHERE org_id = $1 AND handled = false AND (from_e164 = $2 OR ($3::bigint IS NOT NULL AND contact_id = $3))`,
      [orgId, target.phoneE164, target.contactId]
    );

    return res.json({ data: { marked_handled: rowCount ?? 0 } });
  } catch (err: any) {
    return res.status(500).json({ error: { code: 'DATABASE_ERROR', message: err.message } });
  } finally {
    if (client) client.release();
  }
});

/**
 * GET /api/replies/:threadKey
 * Returns the full unified message thread for a saved contact OR unsaved inquiry phone number.
 */
router.get('/:threadKey', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  let client;
  try {
    client = await pool.connect();

    const target = await resolveThreadTarget(client, orgId, req.params.threadKey);
    if (!target) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Conversation thread not found' } });
    }

    const { contact, contactId, phoneE164, profileName } = target;

    // 1. Fetch Inbound Messages
    const { rows: inbounds } = await client.query(
      `SELECT id, 'inbound' as direction, body, media, is_stop, handled, received_at as timestamp, wa_message_id, from_name
       FROM inbound_messages
       WHERE org_id = $1 AND (from_e164 = $2 OR ($3::bigint IS NOT NULL AND contact_id = $3))`,
      [orgId, phoneE164, contactId]
    );

    // 2. Fetch Outbound 1-on-1 Replies
    const { rows: outbounds } = await client.query(
      `SELECT id, 'outbound' as direction, body, null as media, false as is_stop, true as handled,
              created_at as timestamp, wa_message_id, status, error_message
       FROM outbound_replies
       WHERE org_id = $1 AND (to_e164 = $2 OR ($3::bigint IS NOT NULL AND contact_id = $3))`,
      [orgId, phoneE164, contactId]
    );

    // 3. Fetch Campaign Template Broadcasts Sent (if contact exists)
    let campaignMsgs: any[] = [];
    if (contactId) {
      const campRes = await client.query(
        `SELECT m.id, 'campaign' as direction, t.name as body, null as media, false as is_stop, true as handled,
                m.sent_at as timestamp, m.wa_message_id, m.status, m.error_message
         FROM messages m
         JOIN campaigns camp ON m.campaign_id = camp.id
         JOIN templates t ON camp.template_id = t.id
         WHERE m.contact_id = $1 AND m.org_id = $2 AND m.sent_at IS NOT NULL`,
        [contactId, orgId]
      );
      campaignMsgs = campRes.rows;
    }

    const thread = [...inbounds, ...outbounds, ...campaignMsgs].sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );

    const sortedInbounds = [...inbounds].sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
    const lastInbound = sortedInbounds[0];
    const isWindowOpen =
      lastInbound && new Date().getTime() - new Date(lastInbound.timestamp).getTime() < 24 * 60 * 60 * 1000;

    const resolvedDisplayName =
      contact?.name || profileName || sortedInbounds.find((i) => i.from_name)?.from_name || phoneE164;

    return res.json({
      data: {
        contact: contact || {
          id: null,
          name: resolvedDisplayName,
          whatsapp_e164: phoneE164,
        },
        is_saved_contact: Boolean(contact),
        from_e164: phoneE164,
        display_name: resolvedDisplayName,
        is_window_open: Boolean(isWindowOpen),
        last_inbound_at: lastInbound?.timestamp || null,
        thread,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ error: { code: 'DATABASE_ERROR', message: err.message } });
  } finally {
    if (client) client.release();
  }
});

/**
 * POST /api/replies/:threadKey/send
 * Sends 1-on-1 free-form message in thread (Text, Image, Video, Document) to a contact or unsaved inquiry.
 * Enforces 24-hour window.
 */
router.post('/:threadKey/send', upload.any(), async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  const { text, type: requestedType, media_url } = req.body;

  const uploadedFile =
    req.files && Array.isArray(req.files) && req.files.length > 0
      ? (req.files as Express.Multer.File[])[0]
      : req.file;

  if ((!text || !text.trim()) && !uploadedFile && !media_url) {
    return res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Message text or media is required' } });
  }

  let client;
  try {
    client = await pool.connect();

    const target = await resolveThreadTarget(client, orgId, req.params.threadKey);
    if (!target) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Conversation thread not found' } });
    }

    const { contactId, phoneE164: to } = target;

    // 2. Enforce 24-hour customer care window
    const { rows: windowRows } = await client.query(
      `SELECT id, received_at FROM inbound_messages
       WHERE org_id = $1
         AND (from_e164 = $2 OR ($3::bigint IS NOT NULL AND contact_id = $3))
         AND received_at >= NOW() - INTERVAL '24 hours'
       ORDER BY received_at DESC LIMIT 1`,
      [orgId, to, contactId]
    );

    if (windowRows.length === 0) {
      return res.status(409).json({
        error: {
          code: 'WINDOW_CLOSED',
          message: 'The 24-hour customer care window is closed. Send an approved template instead.',
        },
      });
    }

    // 3. Credentials
    const { rows: accRows } = await client.query(
      `SELECT phone_number_id, token_encrypted, graph_version FROM whatsapp_accounts WHERE org_id = $1`,
      [orgId]
    );
    if (accRows.length === 0) {
      return res.status(400).json({ error: { code: 'NOT_CONFIGURED', message: 'WhatsApp account not configured' } });
    }

    const { phone_number_id, token_encrypted, graph_version } = accRows[0];
    const token = decryptToken(token_encrypted, env.ENCRYPTION_KEY);

    const clientToUse = new WhatsAppClient(graph_version || 'v21.0');

    let msgType: 'text' | 'image' | 'video' | 'document' = 'text';
    let mediaId: string | undefined = undefined;

    if (uploadedFile) {
      const mime = uploadedFile.mimetype.toLowerCase();
      if (mime.startsWith('image/')) msgType = 'image';
      else if (mime.startsWith('video/')) msgType = 'video';
      else msgType = 'document';

      const upRes = await clientToUse.uploadMedia(
        phone_number_id,
        token,
        uploadedFile.buffer,
        uploadedFile.mimetype,
        uploadedFile.originalname || (msgType === 'document' ? 'document.pdf' : 'media')
      );
      mediaId = upRes.mediaId;
    } else if (media_url) {
      msgType = (requestedType || 'image') as any;
    }

    const payload: any = {
      text: text?.trim() || '',
      caption: text?.trim() || undefined,
      mediaId,
      link: media_url || undefined,
      filename: uploadedFile?.originalname || 'document.pdf',
    };

    const sendRes = await clientToUse.sendFreeForm(phone_number_id, token, to, msgType, payload);
    const waMsgId = sendRes.wa_message_id || null;

    // 4. Save into outbound_replies and mark inquiry handled
    const displayBody =
      text?.trim() || `[${msgType.toUpperCase()}${uploadedFile?.originalname ? `: ${uploadedFile.originalname}` : ''}]`;
    const { rows: outRows } = await client.query(
      `INSERT INTO outbound_replies (org_id, contact_id, to_e164, body, wa_message_id, status, sent_at)
       VALUES ($1, $2, $3, $4, $5, 'sent', NOW())
       RETURNING *`,
      [orgId, contactId, to, displayBody, waMsgId]
    );

    await client.query(
      `UPDATE inbound_messages SET handled = true
       WHERE org_id = $1 AND handled = false AND (from_e164 = $2 OR ($3::bigint IS NOT NULL AND contact_id = $3))`,
      [orgId, to, contactId]
    );

    return res.status(201).json({ data: outRows[0] });
  } catch (err: any) {
    return res.status(500).json({ error: { code: 'SEND_FAILED', message: err.message } });
  } finally {
    if (client) client.release();
  }
});

/**
 * POST /api/replies/:id/handled
 * Marks an individual inbound message inquiry as handled.
 */
router.post('/:id/handled', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  let client;
  try {
    client = await pool.connect();
    const { rowCount } = await client.query(
      `UPDATE inbound_messages SET handled = true WHERE id = $1 AND org_id = $2`,
      [req.params.id, orgId]
    );
    return res.json({ data: { success: (rowCount ?? 0) > 0 } });
  } finally {
    if (client) client.release();
  }
});

export default router;
