/**
 * CLI numeric option parsing kept free of schema dependencies so the served
 * search path does not have to load the validation runtime for every query.
 */
export function parseCliIntegerOption(
  name: string,
  raw: string,
  options: { min?: number; max?: number } = {},
): number {
  const value = raw.trim();
  if (!/^[+-]?\d+$/.test(value)) {
    throw new Error(`Invalid ${name}: expected integer`);
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid ${name}: expected safe integer`);
  }

  enforceRange(name, parsed, options);
  return parsed;
}

export function parseCliNumberOption(
  name: string,
  raw: string,
  options: { min?: number; max?: number } = {},
): number {
  const value = raw.trim();
  if (value === '') {
    throw new Error(`Invalid ${name}: expected finite number`);
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid ${name}: expected finite number`);
  }

  enforceRange(name, parsed, options);
  return parsed;
}

function enforceRange(name: string, value: number, options: { min?: number; max?: number }): void {
  if (options.min !== undefined && value < options.min) {
    throw new Error(`Invalid ${name}: expected >= ${options.min}`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new Error(`Invalid ${name}: expected <= ${options.max}`);
  }
}
