/**
 * Interpreta TRUST_PROXY, que define quais proxies podem informar o IP do
 * cliente pelo header X-Forwarded-For:
 *
 * - "false" (padrão): ignora o header; o IP é o da conexão. Use localmente.
 * - lista de endereços/faixas separados por vírgula, ex.:
 *   "loopback,uniquelocal,173.245.48.0/20": o IP do cliente é o primeiro
 *   endereço, lendo o X-Forwarded-For da direita para a esquerda, que NÃO é um
 *   desses proxies. Entradas que o próprio cliente colocou no header ficam à
 *   esquerda e nunca são alcançadas, então não dá para forjar o IP.
 * - "true": confia em qualquer origem e usa a entrada mais à esquerda do header,
 *   que o cliente controla. NÃO use quando o IP importa (ex.: limite de
 *   requisições): qualquer um contorna o limite enviando um X-Forwarded-For falso.
 */
export function parseTrustProxy(value: string): boolean | string {
  if (value === '' || value === 'false') return false;
  if (value === 'true') return true;
  return value;
}
