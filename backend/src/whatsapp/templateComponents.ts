/**
 * Shared WhatsApp Template Component Builders (Body & Button Parameters)
 */

function sanitizeTemplateText(val: any, fallback = 'Customer'): string {
  return (
    String(val || fallback)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{5,}/g, '    ')
      .trim()
      .slice(0, 1024) || fallback
  );
}

/**
 * Extracts sorted unique {{1}}, {{2}} body variable indices and builds sanitized body parameters.
 */
export function buildTemplateBodyComponents(
  templateComponents: any[],
  primaryValue: string,
  varsMap: Record<string, any> = {},
  secondaryFallback?: string
) {
  const comps = Array.isArray(templateComponents) ? templateComponents : [];
  const bodyComp = comps.find((c: any) => c.type === 'BODY');
  const matches: string[] = (bodyComp?.text || '').match(/\{\{(\d+)\}\}/g) || [];
  const indices: number[] = Array.from(
    new Set<number>(matches.map((m) => parseInt(m.replace(/\D/g, ''), 10)))
  ).sort((a, b) => a - b);

  if (indices.length === 0) return [];

  const parameters = indices.map((varNum, idx) => {
    const raw =
      varsMap[String(varNum)] ?? (idx === 0 ? primaryValue : secondaryFallback || primaryValue);
    return { type: 'text', text: sanitizeTemplateText(raw) };
  });

  return [{ type: 'body', parameters }];
}

/**
 * Builds required Meta send-time button components for COPY_CODE and dynamic URL buttons.
 */
export function buildTemplateButtonComponents(
  templateComponents: any[],
  varsMap: Record<string, any> = {}
) {
  const comps = Array.isArray(templateComponents) ? templateComponents : [];
  const buttonsComp = comps.find((c: any) => c.type === 'BUTTONS');
  const buttons = Array.isArray(buttonsComp?.buttons) ? buttonsComp.buttons : [];
  const result: any[] = [];

  buttons.forEach((btn: any, idx: number) => {
    const bType = (btn.type || '').toUpperCase();
    if (bType === 'COPY_CODE') {
      const code = String(
        varsMap.coupon_code || varsMap[`button_${idx}`] || btn.example?.[0] || 'OFFER'
      )
        .trim()
        .slice(0, 15);
      result.push({
        type: 'button',
        sub_type: 'copy_code',
        index: String(idx),
        parameters: [{ type: 'coupon_code', coupon_code: code || 'OFFER' }],
      });
    } else if (bType === 'URL' && /\{\{\d+\}\}/.test(btn.url || '')) {
      const suffix = String(
        varsMap[`button_url_${idx}`] || varsMap[`button_${idx}`] || btn.example?.[0] || ''
      ).trim();
      if (suffix) {
        result.push({
          type: 'button',
          sub_type: 'url',
          index: String(idx),
          parameters: [{ type: 'text', text: suffix }],
        });
      }
    }
  });

  return result;
}
