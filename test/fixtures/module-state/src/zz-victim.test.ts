import { describe, expect, it } from 'vitest';
import { config } from './config';

describe('module state victim', () => {
  it('expects the default module state', () => {
    expect(config.mode).toBe('clean');
  });
});
