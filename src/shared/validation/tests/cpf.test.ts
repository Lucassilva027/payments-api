import { isValidCpf, maskCpf, normalizeCpf } from '../cpf';

describe('CPF', () => {
  it.each(['11032341882', '52998224725', '39053344705'])('aceita CPF válido %s', (cpf) => {
    expect(isValidCpf(cpf)).toBe(true);
  });

  it.each([
    ['dígito verificador errado', '11032341883'],
    ['segundo dígito errado', '52998224726'],
    ['sequência repetida', '11111111111'],
    ['zeros', '00000000000'],
    ['curto', '1103234188'],
    ['longo', '110323418820'],
    ['com letras', '1103234188a'],
    ['vazio', ''],
  ])('rejeita %s', (_case, cpf) => {
    expect(isValidCpf(cpf)).toBe(false);
  });

  it('normaliza removendo pontuação', () => {
    expect(normalizeCpf('110.323.418-82')).toBe('11032341882');
    expect(normalizeCpf(' 110 323 418 82 ')).toBe('11032341882');
  });

  it('mascara mostrando só os dígitos do meio', () => {
    expect(maskCpf('11032341882')).toBe('***.323.418-**');
    expect(maskCpf('inválido')).toBe('***');
  });
});
