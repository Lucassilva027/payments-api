/**
 * Simula uma notificação (webhook) da Pagsmile, assinada como a Pagsmile assina.
 *
 * O PIX do sandbox não pode ser pago, então a Pagsmile nunca notifica um
 * pagamento aprovado. Este script permite demonstrar o fluxo completo:
 *
 *   npm run webhook:simulate -- <paymentId>              # SUCCESS: processing -> paid
 *   npm run webhook:simulate -- <paymentId> REFUNDED     # paid -> refunded
 *   npm run webhook:simulate -- <paymentId> EXPIRED --url https://payments-api-fzme.onrender.com
 *
 * Lê do .env: API_KEY (para buscar o trade_no do pagamento), PAGSMILE_APP_ID e
 * PAGSMILE_WEBHOOK_SECRET (a mesma chave configurada na API de destino).
 */
import { config as loadDotenv } from 'dotenv';
import { signPagsmileWebhook } from '../src/modules/payments/gateways/pagsmile-signature';

loadDotenv({ quiet: true });

function fail(message: string): never {
  console.error(`Erro: ${message}`);
  process.exit(1);
}

async function main() {
  const args = process.argv.slice(2);
  const urlFlag = args.indexOf('--url');
  const baseUrl = (urlFlag >= 0 ? args.splice(urlFlag, 2)[1] : undefined) ?? 'http://localhost:3333';
  const [paymentId, tradeStatus = 'SUCCESS'] = args;

  if (!paymentId) fail('informe o ID do pagamento: npm run webhook:simulate -- <paymentId> [STATUS] [--url <api>]');
  const { API_KEY: apiKey, PAGSMILE_APP_ID: appId, PAGSMILE_WEBHOOK_SECRET: secret } = process.env;
  if (!apiKey || !appId || !secret) fail('defina API_KEY, PAGSMILE_APP_ID e PAGSMILE_WEBHOOK_SECRET no .env');

  const paymentResponse = await fetch(`${baseUrl}/payments/${paymentId}`, { headers: { 'x-api-key': apiKey } });
  if (!paymentResponse.ok) fail(`não foi possível consultar o pagamento (HTTP ${paymentResponse.status})`);
  const payment = (await paymentResponse.json()) as {
    status: string;
    amountInCents: number;
    gateway: { transactionId: string | null };
  };
  if (!payment.gateway.transactionId) fail('o pagamento não tem cobrança no gateway (gateway.transactionId vazio)');

  // Mesmos campos que a Pagsmile envia; a assinatura cobre este texto exato.
  const rawBody = JSON.stringify({
    app_id: appId,
    trade_no: payment.gateway.transactionId,
    out_trade_no: paymentId,
    trade_status: tradeStatus,
    method: 'PIX',
    amount: (payment.amountInCents / 100).toFixed(2),
    currency: 'BRL',
    timestamp: String(Math.floor(Date.now() / 1000)),
  });

  const webhookResponse = await fetch(`${baseUrl}/webhooks/pagsmile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Pagsmile-Signature': signPagsmileWebhook(rawBody, secret) },
    body: rawBody,
  });
  console.log(`Webhook ${tradeStatus}: HTTP ${webhookResponse.status} ${await webhookResponse.text()}`);

  const after = (await (
    await fetch(`${baseUrl}/payments/${paymentId}`, { headers: { 'x-api-key': apiKey } })
  ).json()) as { status: string };
  console.log(`Status do pagamento: ${payment.status} -> ${after.status}`);
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
