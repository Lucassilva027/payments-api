import { errorResponseSchema } from '../../../shared/http/error-response.schema';
import { paymentErrorExamples, paymentExamples, paymentListExample } from '../schemas/payment.examples';
import { paymentListResponseSchema, paymentResponseSchema } from '../schemas/payment.schemas';
import { canTransition } from '../services/payment-state-machine';

/**
 * Os exemplos aparecem no Swagger: se o contrato mudar e os exemplos não,
 * a documentação mentiria. Estes testes impedem essa divergência.
 */
describe('exemplos da documentação', () => {
  it.each(Object.entries(paymentExamples))('pagamento "%s" respeita o schema de resposta', (_name, example) => {
    expect(paymentResponseSchema.safeParse(example).success).toBe(true);
  });

  it.each(Object.entries(paymentExamples))('pagamento "%s" tem histórico coerente com a máquina de estados', (_name, example) => {
    const history = example.statusHistory;
    expect(history[0]).toMatchObject({ from: null, to: 'pending' });
    history.slice(1).forEach((entry, index) => {
      expect(entry.from).toBe(history[index]!.to);
      expect(canTransition(entry.from!, entry.to)).toBe(true);
    });
    expect(history.at(-1)!.to).toBe(example.status);
  });

  it('a listagem de exemplo respeita o schema', () => {
    expect(paymentListResponseSchema.safeParse(paymentListExample).success).toBe(true);
  });

  it.each(Object.entries(paymentErrorExamples))('erro "%s" respeita o formato de erro', (_name, example) => {
    expect(errorResponseSchema.safeParse(example).success).toBe(true);
  });
});
