/** Remove pontuação: "110.323.418-82" -> "11032341882". */
export function normalizeCpf(value: string): string {
  return value.replace(/\D/g, '');
}

/**
 * Valida um CPF (só dígitos) pelos dois dígitos verificadores.
 * Rejeita sequências repetidas (000.000.000-00, 111...), que passam no cálculo mas não existem.
 */
export function isValidCpf(digits: string): boolean {
  if (!/^\d{11}$/.test(digits) || /^(\d)\1{10}$/.test(digits)) {
    return false;
  }

  const numbers = digits.split('').map(Number);
  const checkDigit = (length: number) => {
    const sum = numbers.slice(0, length).reduce((total, digit, index) => total + digit * (length + 1 - index), 0);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };

  return checkDigit(9) === numbers[9] && checkDigit(10) === numbers[10];
}

/** Mascara o CPF para exibição: "11032341882" -> "***.323.418-**". */
export function maskCpf(digits: string): string {
  if (!/^\d{11}$/.test(digits)) return '***';
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
}
