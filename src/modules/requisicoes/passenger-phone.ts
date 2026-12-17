export function passengerPhone(value?: string | null): string | null {
  const compact = (value ?? '').replace(/[\s().-]/g, '');
  const national = compact.replace(/^\+?55(?=\d{10,11}$)/, '');
  return /^[1-9]\d{9,10}$/.test(national) ? national : null;
}
