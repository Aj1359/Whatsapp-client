/**
 * Meta WhatsApp Cloud API Client
 * Exactly implements the 8 integration functions from PRD Page 17
 */

import { classifyMetaError } from './errors.js';

export interface WhatsAppClientConfig {
  graphVersion?: string; // defaults to 'v21.0'
}

export class WhatsAppClient {
  private base: string;

  constructor(graphVersion: string = 'v21.0') {
    this.base = `https://graph.facebook.com/${graphVersion}`;
  }

  /**
   * 1. testConnection
   * GET /{phone-number-id}?fields=display_phone_number,verified_name,quality_rating
   * Used by: Test button; saves display number, verified name, and quality rating
   */
  async testConnection(phoneNumberId: string, token: string) {
    const url = `${this.base}/${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    const data: any = await res.json();
    if (!res.ok) {
      const code = data?.error?.code;
      const errorInfo = classifyMetaError(code, res.status);
      throw new Error(data?.error?.message || errorInfo.message);
    }

    return {
      display_phone_number: data.display_phone_number as string,
      verified_name: data.verified_name as string,
      quality_rating: data.quality_rating as string,
    };
  }

  /**
   * 2. subscribeApp
   * POST /{waba-id}/subscribed_apps
   * Used by: Runs when credentials are saved so Meta sends webhooks to our app
   */
  async subscribeApp(wabaId: string, token: string) {
    const url = `${this.base}/${wabaId}/subscribed_apps`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    const data: any = await res.json();
    if (!res.ok) {
      throw new Error(data?.error?.message || 'Failed to subscribe app to WABA');
    }
    return data;
  }

  /**
   * 3. uploadMedia
   * POST /{phone-number-id}/media (multipart: messaging_product=whatsapp, file, type)
   * Used by: Campaign start; returns id saved as media_id
   */
  async uploadMedia(phoneNumberId: string, token: string, fileBuffer: Buffer, mimeType: string, filename = 'image.jpg') {
    const url = `${this.base}/${phoneNumberId}/media`;
    const formData = new FormData();
    formData.append('messaging_product', 'whatsapp');
    formData.append('type', mimeType);
    const blob = new Blob([fileBuffer], { type: mimeType });
    formData.append('file', blob, filename);

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: formData,
    });

    const data: any = await res.json();
    if (!res.ok) {
      throw new Error(data?.error?.message || 'Media upload failed');
    }

    return { mediaId: data.id as string };
  }

  /**
   * 3b. getMediaUrl & downloadMedia
   * Fetches temporary authenticated Meta media URL and downloads bytes.
   */
  async getMediaUrl(mediaId: string, token: string): Promise<{ url: string; mime_type?: string }> {
    const url = `${this.base}/${mediaId}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data: any = await res.json();
    if (!res.ok || !data?.url) {
      throw new Error(data?.error?.message || 'Failed to resolve Meta media URL');
    }
    return { url: data.url as string, mime_type: data.mime_type as string | undefined };
  }

  async downloadMedia(mediaUrl: string, token: string): Promise<{ buffer: Buffer; contentType: string }> {
    const res = await fetch(mediaUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'ReachFlow-MediaProxy/1.0',
      },
    });
    if (!res.ok) {
      throw new Error(`Failed downloading Meta media (${res.status})`);
    }
    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    const buffer = Buffer.from(await res.arrayBuffer());
    return { buffer, contentType };
  }

  /**
   * 3c. uploadMediaFromUrl
   * Downloads an external or Meta sample URL, validates magic bytes (JPG/PNG/MP4/PDF),
   * rejects HTML/WebP/GIF upfront, and uploads to Meta Media API to return a numeric media_id.
   */
  async uploadMediaFromUrl(
    phoneNumberId: string,
    token: string,
    rawUrl: string,
    expectedType: 'image' | 'video' | 'document' = 'image'
  ): Promise<{ mediaId: string; mimeType: string }> {
    let resolvedUrl = rawUrl.trim();

    if (resolvedUrl.includes('drive.google.com') || resolvedUrl.includes('docs.google.com')) {
      const m = resolvedUrl.match(/\/d\/([a-zA-Z0-9_-]+)/) || resolvedUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/);
      if (m?.[1]) {
        resolvedUrl = `https://drive.google.com/uc?export=download&id=${m[1]}`;
      }
    } else if (resolvedUrl.includes('images.unsplash.com') && !resolvedUrl.includes('fm=')) {
      resolvedUrl += (resolvedUrl.includes('?') ? '&' : '?') + 'fm=jpg';
    }

    const res = await fetch(resolvedUrl, {
      method: 'GET',
      headers: {
        Accept: 'image/jpeg,image/png,video/mp4,application/pdf,*/*',
        'User-Agent': 'ReachFlow-MediaFetcher/1.0',
      },
    });

    if (!res.ok) {
      throw new Error(`Could not fetch header media URL (HTTP ${res.status})`);
    }

    const headerType = (res.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < 16) {
      throw new Error('Header media URL returned an empty or invalid file');
    }

    const headAscii = buffer.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
    const isHtml = headerType === 'text/html' || headAscii.startsWith('<!doctype') || headAscii.startsWith('<html');
    const isWebp =
      headerType === 'image/webp' ||
      (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP');
    const isGif = headerType === 'image/gif' || buffer.subarray(0, 4).toString('ascii') === 'GIF8';

    if (isHtml || isWebp || isGif) {
      throw new Error(
        `Unsupported media format (${isHtml ? 'HTML webpage' : isWebp ? 'WebP' : 'GIF'}). WhatsApp Cloud API requires a direct JPG, PNG, MP4, or PDF file.`
      );
    }

    let finalMime = headerType;
    let filename = 'media.bin';

    const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isPdf = buffer.subarray(0, 4).toString('ascii') === '%PDF';
    const isMp4 = buffer.subarray(4, 8).toString('ascii') === 'ftyp';

    if (isPng || headerType === 'image/png') {
      finalMime = 'image/png';
      filename = 'header.png';
    } else if (isJpeg || headerType === 'image/jpeg' || headerType === 'image/jpg') {
      finalMime = 'image/jpeg';
      filename = 'header.jpg';
    } else if (isPdf || headerType === 'application/pdf') {
      finalMime = 'application/pdf';
      filename = 'document.pdf';
    } else if (isMp4 || headerType === 'video/mp4') {
      finalMime = 'video/mp4';
      filename = 'header.mp4';
    } else {
      finalMime = expectedType === 'video' ? 'video/mp4' : expectedType === 'document' ? 'application/pdf' : 'image/jpeg';
      filename = expectedType === 'video' ? 'header.mp4' : expectedType === 'document' ? 'document.pdf' : 'header.jpg';
    }

    const uploaded = await this.uploadMedia(phoneNumberId, token, buffer, finalMime, filename);
    return { mediaId: uploaded.mediaId, mimeType: finalMime };
  }

  /**
   * 4. uploadTemplateSample
   * POST /{app-id}/uploads?file_length=&file_type=&file_name= -> upload ID
   * POST /{upload-id} with header Authorization: OAuth <token>, file_offset: 0 -> returns handle h
   * Needed once per template with image header; uses META_APP_ID
   */
  async uploadTemplateSample(appId: string, appToken: string, fileBuffer: Buffer, mimeType: string, fileName = 'sample.jpg') {
    // Step 4a: create upload session
    const sessionUrl = `${this.base}/${appId}/uploads?file_length=${fileBuffer.length}&file_type=${encodeURIComponent(mimeType)}&file_name=${encodeURIComponent(fileName)}`;
    const sessRes = await fetch(sessionUrl, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${appToken}`,
      },
    });

    const sessData: any = await sessRes.json();
    if (!sessRes.ok) {
      throw new Error(sessData?.error?.message || 'Failed to create upload session for template sample');
    }

    const uploadId = sessData.id;

    // Step 4b: upload file bytes
    const uploadUrl = `${this.base}/${uploadId}`;
    const uploadRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${appToken}`,
        file_offset: '0',
        'Content-Type': mimeType,
      },
      body: fileBuffer,
    });

    const uploadData: any = await uploadRes.json();
    if (!uploadRes.ok) {
      throw new Error(uploadData?.error?.message || 'Failed to upload template sample bytes');
    }

    return { handle: uploadData.h as string };
  }

  /**
   * 5. createTemplate
   * POST /{waba-id}/message_templates
   * Used by: Template submit
   */
  async createTemplate(wabaId: string, token: string, template: {
    name: string;
    language: string;
    category: 'MARKETING' | 'UTILITY';
    components: any[];
  }) {
    const url = `${this.base}/${wabaId}/message_templates`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(template),
    });

    const data: any = await res.json();
    if (!res.ok) {
      throw new Error(data?.error?.message || 'Template submission failed');
    }

    return data;
  }

  /**
   * 6. listTemplates
   * GET /{waba-id}/message_templates?fields=name,status,category,language,components,rejected_reason&limit=100
   * Used by: Template sync
   */
  async listTemplates(wabaId: string, token: string) {
    let url = `${this.base}/${wabaId}/message_templates?fields=name,status,category,language,components,rejected_reason&limit=100`;
    const allTemplates: any[] = [];

    while (url) {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      const data: any = await res.json();
      if (!res.ok) {
        throw new Error(data?.error?.message || 'Failed to list message templates');
      }

      if (Array.isArray(data.data)) {
        allTemplates.push(...data.data);
      }

      url = data.paging?.next || null;
    }

    return allTemplates;
  }

  /**
   * 7. sendTemplate
   * POST /{phone-number-id}/messages
   * Used by: Sender worker
   * Success response holds message ID at messages[0].id -> save as wa_message_id
   */
  async sendTemplate(
    phoneNumberId: string,
    token: string,
    to: string, // E.164 without '+'
    templateName: string,
    languageCode: string,
    components: any[]
  ): Promise<{ success: boolean; wa_message_id?: string; error?: any }> {
    const cleanedTo = to.replace(/^\+/, '');
    const url = `${this.base}/${phoneNumberId}/messages`;

    const body = {
      messaging_product: 'whatsapp',
      to: cleanedTo,
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode },
        components,
      },
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const data: any = await res.json();
    if (!res.ok) {
      const code = data?.error?.code;
      const classified = classifyMetaError(code, res.status);
      return {
        success: false,
        error: {
          code,
          message: data?.error?.error_data?.details || data?.error?.message || classified.message,
          severity: classified.severity,
          isRetryable: classified.isRetryable,
          isCampaignFatal: classified.isCampaignFatal,
        },
      };
    }

    return {
      success: true,
      wa_message_id: data.messages?.[0]?.id,
    };
  }

  /**
   * 8. sendFreeForm
   * POST /{phone-number-id}/messages with type text, image, video, document, or audio
   * Only if contact messaged within last 24 hours (check inbound_messages)
   */
  async sendFreeForm(
    phoneNumberId: string,
    token: string,
    to: string,
    type: 'text' | 'image' | 'video' | 'document' | 'audio',
    payload: {
      text?: string;
      mediaId?: string;
      link?: string;
      caption?: string;
      filename?: string;
    }
  ) {
    const cleanedTo = to.replace(/^\+/, '');
    const url = `${this.base}/${phoneNumberId}/messages`;

    const body: any = {
      messaging_product: 'whatsapp',
      to: cleanedTo,
      type,
    };

    if (type === 'text') {
      body.text = { body: payload.text ?? '', preview_url: false };
    } else if (type === 'image') {
      body.image = payload.mediaId
        ? { id: payload.mediaId, caption: payload.caption }
        : { link: payload.link, caption: payload.caption };
    } else if (type === 'video') {
      body.video = payload.mediaId
        ? { id: payload.mediaId, caption: payload.caption }
        : { link: payload.link, caption: payload.caption };
    } else if (type === 'document') {
      body.document = payload.mediaId
        ? { id: payload.mediaId, caption: payload.caption, filename: payload.filename || 'document.pdf' }
        : { link: payload.link, caption: payload.caption, filename: payload.filename || 'document.pdf' };
    } else if (type === 'audio') {
      body.audio = payload.mediaId
        ? { id: payload.mediaId }
        : { link: payload.link };
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const data: any = await res.json();
    if (!res.ok) {
      throw new Error(data?.error?.message || 'Freeform message failed');
    }

    return {
      success: true,
      wa_message_id: data.messages?.[0]?.id,
    };
  }
}

export const defaultWhatsAppClient = new WhatsAppClient();

