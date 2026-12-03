import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Assinatura das notificações (webhooks) da Pagsmile.
 * https://docs.pagsmile.com/reference/payin/notification/security.md
 *
 * Header: `Pagsmile-Signature: t=<unix timestamp>,v2=<hex>`, em que v2 é o
 * HMAC-SHA256 do corpo da requisição EXATAMENTE como recebido (sem reformatar
 * o JSON), usando a chave secreta da conta como chave do HMAC.
 */

export const PAGSMILE_SIGNATURE_HEADER = 'pagsmile-signature';

/** Notificações com timestamp mais antigo que isso são recusadas (proteção contra replay). */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type SignatureCheck = 'valid' | 'missing' | 'malformed' | 'invalid' | 'expired';

function hmacHex(rawBody: string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

/** Gera o valor do header, como a Pagsmile faria (usado em testes e no script de simulação). */
export function signPagsmileWebhook(rawBody: string, secret: string, timestampSeconds = Math.floor(Date.now() / 1000)): string {
  return `t=${timestampSeconds},v2=${hmacHex(rawBody, secret)}`;
}

export function verifyPagsmileSignature(
  rawBody: string,
  header: string | undefined,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): SignatureCheck {
  if (!header) return 'missing';

  const parts = new Map(
    header.split(',').map((part) => {
      const [key, ...value] = part.trim().split('=');
      return [key, value.join('=')] as const;
    }),
  );
  const timestamp = Number(parts.get('t'));
  const received = parts.get('v2');
  if (!Number.isInteger(timestamp) || !received || !/^[0-9a-f]{64}$/i.test(received)) {
    return 'malformed';
  }

  // Compara em tempo constante: o tempo de resposta não revela quantos bytes batem.
  const expected = Buffer.from(hmacHex(rawBody, secret), 'hex');
  if (!timingSafeEqual(expected, Buffer.from(received, 'hex'))) {
    return 'invalid';
  }

  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) {
    return 'expired';
  }
  return 'valid';
}
