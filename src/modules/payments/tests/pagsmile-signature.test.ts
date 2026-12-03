import { createHmac } from 'node:crypto';
import { SIGNATURE_TOLERANCE_SECONDS, signPagsmileWebhook, verifyPagsmileSignature } from '../gateways/pagsmile-signature';

const SECRET = 'webhook-secret-0123456789';
const BODY = '{"trade_no":"2026120317533900406","trade_status":"SUCCESS"}';
const NOW = 1_796_318_946;

describe('assinatura dos webhooks da Pagsmile', () => {
  it('gera o header no formato da documentação: t=<unix>,v2=<hmac-sha256 hex do corpo>', () => {
    const expected = createHmac('sha256', SECRET).update(BODY).digest('hex');

    expect(signPagsmileWebhook(BODY, SECRET, NOW)).toBe(`t=${NOW},v2=${expected}`);
  });

  it('aceita a assinatura correta dentro da tolerância de tempo', () => {
    const header = signPagsmileWebhook(BODY, SECRET, NOW - 60);

    expect(verifyPagsmileSignature(BODY, header, SECRET, NOW)).toBe('valid');
  });

  it('aceita espaços entre os pares e hex em maiúsculas', () => {
    const [t, v2] = signPagsmileWebhook(BODY, SECRET, NOW).split(',');

    expect(verifyPagsmileSignature(BODY, `${t}, ${v2!.toUpperCase().replace('V2', 'v2')}`, SECRET, NOW)).toBe('valid');
  });

  it.each([
    ['ausente', undefined, 'missing'],
    ['vazia', '', 'missing'],
    ['sem v2', `t=${NOW}`, 'malformed'],
    ['sem t', 'v2=abc', 'malformed'],
    ['v2 que não é hex de 64', `t=${NOW},v2=xyz`, 'malformed'],
    ['t não numérico', `t=agora,v2=${'a'.repeat(64)}`, 'malformed'],
  ])('header %s: %s', (_case, header, expected) => {
    expect(verifyPagsmileSignature(BODY, header, SECRET, NOW)).toBe(expected);
  });

  it('recusa corpo alterado (um único caractere)', () => {
    const header = signPagsmileWebhook(BODY, SECRET, NOW);

    expect(verifyPagsmileSignature(BODY.replace('SUCCESS', 'SUCCESs'), header, SECRET, NOW)).toBe('invalid');
  });

  it('recusa o mesmo JSON re-serializado com outra formatação (a assinatura é do corpo bruto)', () => {
    const header = signPagsmileWebhook(BODY, SECRET, NOW);
    const reformatted = JSON.stringify(JSON.parse(BODY), null, 2);

    expect(verifyPagsmileSignature(reformatted, header, SECRET, NOW)).toBe('invalid');
  });

  it('recusa assinatura feita com outra chave', () => {
    expect(verifyPagsmileSignature(BODY, signPagsmileWebhook(BODY, 'outra-chave', NOW), SECRET, NOW)).toBe('invalid');
  });

  it.each([
    ['antiga demais (replay)', NOW - SIGNATURE_TOLERANCE_SECONDS - 1],
    ['no futuro além da tolerância', NOW + SIGNATURE_TOLERANCE_SECONDS + 1],
  ])('recusa timestamp %s', (_case, timestamp) => {
    expect(verifyPagsmileSignature(BODY, signPagsmileWebhook(BODY, SECRET, timestamp), SECRET, NOW)).toBe('expired');
  });
});
